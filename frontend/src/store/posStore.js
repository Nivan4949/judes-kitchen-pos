import { create } from 'zustand';

const usePOSStore = create(
  (set, get) => ({
      cart: [],
      customer: null,
      loyaltyDiscount: 0,
      manualDiscount: 0,
      appliedPoints: 0,
      
      // Restaurant order state
      activeOrderId: null,
      orderType: 'Dine-in', // Dine-in, Takeaway, Delivery, Online
      waiterName: '',
      tableName: '',
      tableId: '',
      notes: '',
      parcelCharge: 0,
      deliveryCharge: 0,
      
      // Held Orders Queue
      heldOrders: [],

      initSocket: () => {
        console.log('Socket initialization disabled in this build');
      },

      setOrderType: (orderType) => set((state) => ({ 
        orderType,
        // Clear table details if not dine-in
        tableId: orderType === 'Dine-in' ? state.tableId : '',
        tableName: orderType === 'Dine-in' ? state.tableName : '',
        // Clear irrelevant charges
        parcelCharge: orderType === 'Takeaway' ? state.parcelCharge : 0,
        deliveryCharge: orderType === 'Delivery' ? state.deliveryCharge : 0
      })),

      setWaiter: (waiterName) => set({ waiterName }),
      
      setTable: (tableId, tableName) => set({ tableId, tableName }),
      
      setNotes: (notes) => set({ notes }),

      setCharges: (charges) => set((state) => ({
        parcelCharge: charges.parcelCharge !== undefined ? charges.parcelCharge : state.parcelCharge,
        deliveryCharge: charges.deliveryCharge !== undefined ? charges.deliveryCharge : state.deliveryCharge
      })),

      updatePrice: (lineId, price) => set((state) => ({
        cart: state.cart.map((item) => {
          if ((item.cartLineId || item.id) === lineId) {
            const nextPrice = Math.max(0, Number(price) || 0);
            const modifiersPrice = Number(item.modifiersPrice) || 0;
            return {
              ...item,
              sellingPrice: nextPrice,
              finalPrice: nextPrice + modifiersPrice
            };
          }
          return item;
        }),
      })),

      addToCart: (product, quantity = 1, selectedVariant = null, selectedModifiers = [], itemNotes = '') => set((state) => {
        if (!product) return state;

        // Generate a unique identifier for this cart line (based on item + variant + modifiers combination)
        const modifierKey = selectedModifiers.map(m => m.name).sort().join(',');
        const variantKey = selectedVariant ? selectedVariant.name : '';
        const cartLineId = `${product.id}-${variantKey}-${modifierKey}`;

        const existingItem = state.cart.find((item) => item.cartLineId === cartLineId);
        
        // Compute price based on variant and modifiers
        let itemPrice = Number(product.sellingPrice) || 0;
        if (selectedVariant) {
          itemPrice = Number(selectedVariant.price) || 0;
        }
        
        const modifiersPrice = selectedModifiers.reduce((sum, m) => sum + (Number(m.price) || 0), 0);
        const finalPrice = itemPrice + modifiersPrice;

        if (existingItem) {
          const newQuantity = existingItem.quantity + quantity;
          return {
            cart: state.cart.map((item) =>
              item.cartLineId === cartLineId
                ? { ...item, quantity: newQuantity }
                : item
            ),
          };
        }

        const newItem = {
          ...product,
          cartLineId,
          quantity,
          sellingPrice: itemPrice, // Base price or variant price
          modifiersPrice,
          selectedVariant,
          selectedModifiers,
          notes: itemNotes,
          finalPrice // Total price per item unit (base/variant + modifiers)
        };

        return { cart: [...state.cart, newItem] };
      }),

      removeFromCart: (cartLineId) => set((state) => ({
        cart: state.cart.filter((item) => item.cartLineId !== cartLineId),
      })),

      updateQuantity: (cartLineId, quantity) => set((state) => ({
        cart: state.cart.map((item) => {
          if (item.cartLineId === cartLineId) {
            return { ...item, quantity: Math.max(0, quantity) };
          }
          return item;
        }),
      })),

      updateItemNotes: (cartLineId, notes) => set((state) => ({
        cart: state.cart.map((item) => 
          item.cartLineId === cartLineId ? { ...item, notes } : item
        )
      })),

      updateItemCustomizations: (cartLineId, variant, modifiers) => set((state) => {
        return {
          cart: state.cart.map((item) => {
            if (item.cartLineId === cartLineId) {
              const itemPrice = variant ? (Number(variant.price) || 0) : (Number(item.sellingPrice) || 0);
              const modifiersPrice = modifiers.reduce((sum, m) => sum + (Number(m.price) || 0), 0);
              return {
                ...item,
                selectedVariant: variant,
                selectedModifiers: modifiers,
                sellingPrice: itemPrice,
                modifiersPrice,
                finalPrice: itemPrice + modifiersPrice
              };
            }
            return item;
          })
        };
      }),

      clearCart: () => set({ 
        cart: [], 
        customer: null, 
        loyaltyDiscount: 0, 
        manualDiscount: 0, 
        appliedPoints: 0,
        activeOrderId: null,
        waiterName: '',
        tableName: '',
        tableId: '',
        notes: '',
        parcelCharge: 0,
        deliveryCharge: 0
      }),
      
      setCustomer: (customer) => set({ customer, loyaltyDiscount: 0, appliedPoints: 0 }),

      setLoyaltyDiscount: (discount, points) => set({ loyaltyDiscount: discount, appliedPoints: points }),
      
      setManualDiscount: (discount) => set({ manualDiscount: discount }),
      
      // Hold Current Order
      holdCurrentOrder: () => set((state) => {
        if (state.cart.length === 0) return state;

        const orderToHold = {
          id: 'HOLD-' + Date.now().toString().slice(-6),
          activeOrderId: state.activeOrderId,
          orderType: state.orderType,
          waiterName: state.waiterName,
          tableName: state.tableName,
          tableId: state.tableId,
          cart: state.cart,
          customer: state.customer,
          parcelCharge: state.parcelCharge,
          deliveryCharge: state.deliveryCharge,
          notes: state.notes,
          manualDiscount: state.manualDiscount,
          loyaltyDiscount: state.loyaltyDiscount,
          appliedPoints: state.appliedPoints,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        };

        return {
          heldOrders: [...state.heldOrders, orderToHold],
          cart: [],
          customer: null,
          loyaltyDiscount: 0,
          manualDiscount: 0,
          appliedPoints: 0,
          activeOrderId: null,
          waiterName: '',
          tableName: '',
          tableId: '',
          notes: '',
          parcelCharge: 0,
          deliveryCharge: 0
        };
      }),

      // Resume Held Order
      resumeHeldOrder: (heldOrderId) => set((state) => {
        const order = state.heldOrders.find(o => o.id === heldOrderId);
        if (!order) return state;

        return {
          cart: order.cart,
          activeOrderId: order.activeOrderId || null,
          orderType: order.orderType,
          waiterName: order.waiterName || '',
          tableName: order.tableName || '',
          tableId: order.tableId || '',
          customer: order.customer,
          parcelCharge: order.parcelCharge,
          deliveryCharge: order.deliveryCharge,
          notes: order.notes,
          manualDiscount: order.manualDiscount,
          loyaltyDiscount: order.loyaltyDiscount,
          appliedPoints: order.appliedPoints,
          heldOrders: state.heldOrders.filter(o => o.id !== heldOrderId)
        };
      }),

      // Delete Held Order
      deleteHeldOrder: (heldOrderId) => set((state) => ({
        heldOrders: state.heldOrders.filter(o => o.id !== heldOrderId)
      })),

      // Load active running order directly into POS (e.g. from table management floor layout)
      loadRunningOrder: (order, items) => {
        // Map DB items to cart structure
        const cartItems = (items || []).map((item) => {
          const product = item.product || null;
          const modifiers = Array.isArray(item.modifiers) ? item.modifiers : [];
          const modifiersPrice = modifiers.reduce((sum, m) => sum + (Number(m.price) || 0), 0);
          const itemPrice = Number(item.price) || 0;
          const productId = item.productId || product?.id;
          const modifierKey = modifiers.map((m) => m.name).sort().join(',');
          const variantKey = item.variant || '';
          const cartLineId = productId ? `${productId}-${variantKey}-${modifierKey}` : item.id;

          return {
            ...(product || {}),
            cartLineId,
            id: productId,
            name: item.name || product?.name || 'Item',
            quantity: Number(item.quantity) || 0,
            originalQuantity: Number(item.quantity) || 0,
            sellingPrice: itemPrice,
            modifiersPrice,
            selectedVariant: item.variant ? { name: item.variant, price: itemPrice } : null,
            selectedModifiers: modifiers,
            notes: item.notes || '',
            finalPrice: itemPrice + modifiersPrice
          };
        });

        set({
          cart: cartItems,
          activeOrderId: order.id,
          orderType: order.orderType,
          waiterName: order.waiterName || '',
          tableName: order.tableName || '',
          tableId: order.tableId || '',
          notes: order.notes || '',
          parcelCharge: order.parcelCharge || 0,
          deliveryCharge: order.deliveryCharge || 0,
          customer: order.customer || null,
          manualDiscount: order.discount || 0,
          loyaltyDiscount: 0,
          appliedPoints: 0
        });
      },

      getTotals: () => {
        const { cart, loyaltyDiscount, manualDiscount, parcelCharge, deliveryCharge } = get();
        if (!cart) return { subtotal: 0, taxTotal: 0, grandTotal: 0, loyaltyDiscount: 0, manualDiscount: 0, parcelCharge: 0, deliveryCharge: 0 };
        
        const subtotal = cart.reduce(
          (acc, item) => acc + (item.sellingPrice + (item.modifiersPrice || 0)) * (item.quantity || 0),
          0
        );
        const taxTotal = cart.reduce(
          (acc, item) => acc + (((item.sellingPrice + (item.modifiersPrice || 0)) * ((item.gstRate || 0) / 100)) * (item.quantity || 0)),
          0
        );
        const savings = Math.max(
          0,
          cart.reduce(
            (acc, item) => acc + ((Number(item.mrp) || Number(item.sellingPrice) || 0) - (Number(item.sellingPrice) || 0)) * (Number(item.quantity) || 0),
            0
          )
        );
        
        const grandTotal = Math.max(0, subtotal + taxTotal + parcelCharge + deliveryCharge - (loyaltyDiscount || 0) - (manualDiscount || 0));
        const roundedTotal = Math.floor(grandTotal);
        
        return { subtotal, taxTotal, parcelCharge, deliveryCharge, grandTotal, roundedTotal, loyaltyDiscount, manualDiscount, savings };
      },
    })
);

export default usePOSStore;
